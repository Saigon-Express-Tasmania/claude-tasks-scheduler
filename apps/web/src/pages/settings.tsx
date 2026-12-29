import { useState } from 'react'
import { Card, Loaded, Page, Section } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Field, Input, Select, SwitchField, Textarea } from '@/components/ui/form'
import { signOut, useAuth } from '@/lib/auth'
import { POLLING_DEFAULTS } from '@/lib/polling'
import { RequestError, updateRow, useAction, useSettings } from '@/lib/query'
import { supabase } from '@/lib/supabase'
import type { PollingSettings, Settings as SettingsRow } from '@/lib/types'

export default function Settings() {
  return <Loaded query={useSettings()}>{(settings) => <Form key={settings.owner_id} settings={settings} />}</Loaded>
}

const POLLING_LABELS: Record<keyof PollingSettings, string> = { overview: 'Overview', lists: 'Lists', task: 'Open task or queue', logs: 'Running log' }

function Form({ settings }: { settings: SettingsRow }) {
  const [form, setForm] = useState({ ...settings, retries: settings.usage_limit_retry_minutes.join(', ') })
  const set = (patch: Partial<typeof form>) => setForm({ ...form, ...patch })
  const retries = form.retries.split(',').map((n) => Number(n.trim())).filter((n) => Number.isInteger(n) && n > 0)
  const save = useAction(() => {
    const { owner_id, retries: _, ...row } = form
    return updateRow('user_settings', owner_id, { ...row, usage_limit_retry_minutes: retries }, 'owner_id')
  }, 'Settings saved')
  const zones = Intl.supportedValuesOf('timeZone')
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone

  return (
    <Page title="Settings" actions={<Button disabled={!retries.length || save.isPending} onClick={() => save.mutate()}>Save settings</Button>}>
      <div className="grid gap-4 md:gap-5 lg:grid-cols-2">
        <Section title="Display">
          <Card className="grid gap-3 md:gap-4 p-3 md:p-4">
            <Field label="Timezone" hint="Used for schedules, quiet hours and all times shown here.">
              <Select value={form.timezone} onChange={(e) => set({ timezone: e.target.value })}>{[...new Set([form.timezone, local, 'UTC', ...zones])].map((z) => <option key={z}>{z}</option>)}</Select>
            </Field>
            {form.timezone !== local && <Button variant="outline" size="sm" className="w-fit" onClick={() => set({ timezone: local })}>Use this device’s timezone ({local})</Button>}
            <Field label="Theme"><Select value={form.theme} onChange={(e) => set({ theme: e.target.value as SettingsRow['theme'] })}><option value="dark">Dark</option><option value="light">Light</option><option value="system">Match the device</option></Select></Field>
          </Card>
        </Section>
        <Section title="When tasks may run">
          <Card className="grid gap-3 md:gap-4 p-3 md:p-4">
            <SwitchField label="Quiet hours" hint="No new tasks start during this time. “Run now” ignores it." checked={form.quiet_hours_enabled} onChange={(quiet_hours_enabled) => set({ quiet_hours_enabled })} />
            {form.quiet_hours_enabled && <div className="grid grid-cols-2 gap-3 md:gap-4">
              <Field label="From"><Input type="time" value={form.quiet_hours_start.slice(0, 5)} onChange={(e) => set({ quiet_hours_start: e.target.value || '00:00' })} /></Field>
              <Field label="Until"><Input type="time" value={form.quiet_hours_end.slice(0, 5)} onChange={(e) => set({ quiet_hours_end: e.target.value || '00:00' })} /></Field>
            </div>}
            <Field label="Usage limit retries (minutes)" hint="Waiting times used only when Claude does not say when the limit resets. The last one repeats."><Input value={form.retries} aria-invalid={!retries.length} onChange={(e) => set({ retries: e.target.value })} /></Field>
          </Card>
        </Section>
        <Section title="Instructions for every task" className="lg:col-span-2">
          <Card className="p-3 md:p-4"><Field label="Added to each prompt" hint="Project instructions are added after these."><Textarea className="min-h-72 font-mono text-xs" maxLength={20000} value={form.global_instructions} onChange={(e) => set({ global_instructions: e.target.value })} /></Field></Card>
        </Section>
        <Section title="Cloud logs">
          <Card className="grid gap-3 md:gap-4 p-3 md:p-4">
            <Field label="Keep logs for" hint="Tasks and their results are never deleted. The machine keeps complete logs."><Select value={form.log_retention_days} onChange={(e) => set({ log_retention_days: Number(e.target.value) })}>{[...new Set([7, 14, 30, 90, settings.log_retention_days])].sort((a, b) => a - b).map((d) => <option key={d} value={d}>{d} days</option>)}</Select></Field>
            <Field label="Newest part kept per task"><Select value={form.max_cloud_log_kb} onChange={(e) => set({ max_cloud_log_kb: Number(e.target.value) })}>{[...new Set([128, 256, 512, 1024, 2048, settings.max_cloud_log_kb])].sort((a, b) => a - b).map((k) => <option key={k} value={k}>{k} KB</option>)}</Select></Field>
          </Card>
        </Section>
        <Section title="Refresh intervals">
          <Card className="grid gap-3 md:gap-4 p-3 md:p-4">
            <div className="grid grid-cols-2 gap-3 md:gap-4">{(Object.keys(POLLING_LABELS) as (keyof PollingSettings)[]).map((key) => (
              <Field key={key} label={`${POLLING_LABELS[key]} (seconds)`}><Input type="number" min={2} max={600} placeholder={String(POLLING_DEFAULTS[key])} value={form.polling[key] ?? ''} onChange={(e) => {
                const polling = { ...form.polling, [key]: Number(e.target.value) }
                if (!e.target.value) delete polling[key]
                set({ polling })
              }} /></Field>
            ))}</div>
            <p className="text-xs text-muted-foreground">Refreshing stops while this page is not visible. Shorter intervals use more of the free Supabase quota.</p>
          </Card>
        </Section>
        <Account />
      </div>
    </Page>
  )
}

function Account() {
  const { session } = useAuth()
  const [password, setPassword] = useState('')
  const change = useAction(async () => {
    const { error } = await supabase.auth.updateUser({ password })
    if (error) throw new RequestError(error.message, error.code)
    setPassword('')
  }, 'Password changed')
  return (
    <Section title="Account">
      <Card className="grid gap-3 md:gap-4 p-3 md:p-4">
        <p className="text-muted-foreground">Signed in as <span className="text-foreground">{session?.user.email}</span></p>
        <Field label="New password" hint="At least 12 characters."><Input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={password.length < 12 || change.isPending} onClick={() => change.mutate()}>Change password</Button><Button variant="ghost" onClick={signOut}>Log out</Button></div>
      </Card>
    </Section>
  )
}
