import type { Project, TaskSettings } from '@/lib/types'
import { humanize } from '@/lib/format'
import { Field, Input, Select } from './ui/form'

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
export const PROFILES = {
  restricted: { label: 'Restricted', hint: 'Only the approved tools on the machine. Everything else is denied.' },
  automatic: { label: 'Automatic', hint: 'Claude Code decides per action which ones are safe.' },
  trusted: { label: 'Trusted isolated environment', hint: 'Skips all permission checks. The machine must allow it for this directory or have full access.' },
} as const

const number = (text: string) => text === '' ? null : Number(text)

export function ModelField({ value, onChange, fallback }: { value: string | null; onChange: (value: string | null) => void; fallback: string }) {
  return (
    <Field label="Model" hint="An alias such as sonnet, opus or haiku, or a full model name.">
      <Input value={value ?? ''} onChange={(e) => onChange(e.target.value.trim() || null)} placeholder={fallback} list="models" autoCapitalize="none" autoCorrect="off" />
    </Field>
  )
}
export const ModelList = () => <datalist id="models">{['sonnet', 'opus', 'haiku'].map((m) => <option key={m} value={m} />)}</datalist>

export function TaskSettingsFields({ value, onChange, project, inQueue }:
  { value: TaskSettings; onChange: (patch: Partial<TaskSettings>) => void; project: Project | undefined; inQueue: boolean }) {
  const profile = value.permission_profile ?? project?.default_permission_profile
  const byProject = (text: string | number | null | undefined) => `Project default${text ? ` (${text})` : ''}`
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
      <ModelList />
      <ModelField value={value.model} onChange={(model) => onChange({ model })} fallback={byProject(project?.default_model ?? 'Claude default')} />
      <Field label="Reasoning effort">
        <Select value={value.effort ?? ''} onChange={(e) => onChange({ effort: e.target.value || null })}>
          <option value="">{byProject(project?.default_effort ?? 'Claude default')}</option>
          {EFFORTS.map((e) => <option key={e} value={e}>{humanize(e)}</option>)}
        </Select>
      </Field>
      <Field label="Permissions" hint={profile && PROFILES[profile].hint} className="sm:col-span-2 lg:col-span-1 xl:col-span-2">
        <Select value={value.permission_profile ?? ''} onChange={(e) => onChange({ permission_profile: (e.target.value || null) as TaskSettings['permission_profile'] })}>
          <option value="">{byProject(project && PROFILES[project.default_permission_profile].label)}</option>
          {Object.entries(PROFILES).map(([key, { label }]) => <option key={key} value={key}>{label}</option>)}
        </Select>
      </Field>
      <Field label="Claude session" className="sm:col-span-2 lg:col-span-1 xl:col-span-2">
        <Select value={value.session_mode} onChange={(e) => onChange({ session_mode: e.target.value as TaskSettings['session_mode'], resume_session_id: null })}>
          <option value="fresh">Start a new session</option>
          <option value="continue_previous" disabled={!inQueue}>Continue the previous task’s session</option>
          <option value="resume">Resume a specific session</option>
        </Select>
      </Field>
      {value.session_mode === 'resume' && (
        <Field label="Session ID" className="sm:col-span-2 lg:col-span-1 xl:col-span-2" hint="Shown on the page of the task that created it.">
          <Input value={value.resume_session_id ?? ''} onChange={(e) => onChange({ resume_session_id: e.target.value.trim() || null })} autoCapitalize="none" className="font-mono" />
        </Field>
      )}
      <Field label="Time limit (minutes)">
        <Input type="number" min={1} max={1440} inputMode="numeric" value={value.timeout_minutes ?? ''} placeholder={String(project?.default_timeout_minutes ?? '')} onChange={(e) => onChange({ timeout_minutes: number(e.target.value) })} />
      </Field>
      <Field label="Turn limit">
        <Input type="number" min={1} max={10000} inputMode="numeric" value={value.max_turns ?? ''} placeholder="No limit" onChange={(e) => onChange({ max_turns: number(e.target.value) })} />
      </Field>
      <Field label="Attempts">
        <Input type="number" min={1} max={20} inputMode="numeric" value={value.max_attempts ?? ''} placeholder={String(project?.default_max_attempts ?? '')} onChange={(e) => onChange({ max_attempts: number(e.target.value) })} />
      </Field>
      <Field label="First retry after (seconds)">
        <Input type="number" min={5} max={86400} inputMode="numeric" value={value.retry_backoff_seconds ?? ''} placeholder={String(project?.retry_backoff_seconds ?? '')} onChange={(e) => onChange({ retry_backoff_seconds: number(e.target.value) })} />
      </Field>
      <Field label="Tests after the task">
        <Select value={value.run_tests === null ? '' : String(value.run_tests)} onChange={(e) => onChange({ run_tests: e.target.value === '' ? null : e.target.value === 'true' })}>
          <option value="">{byProject(project?.run_tests && project.test_command ? 'run' : 'do not run')}</option>
          <option value="true">Run the test command</option>
          <option value="false">Do not run tests</option>
        </Select>
      </Field>
      <Field label="Git protection">
        <Select value={value.git_checkpoint ?? ''} onChange={(e) => onChange({ git_checkpoint: (e.target.value || null) as TaskSettings['git_checkpoint'] })}>
          <option value="">{byProject(project && GIT_MODES[project.git_checkpoint].toLowerCase())}</option>
          {Object.entries(GIT_MODES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </Select>
      </Field>
    </div>
  )
}
export const GIT_MODES = { off: 'Off', record: 'Record changes', branch: 'Separate task branch' } as const
