import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Chip,
  Grid,
  Group,
  NumberInput,
  Radio,
  Select,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
  Title,
} from '@mantine/core';
import { IconAlertCircle, IconCircleCheck, IconFlask, IconPlus, IconTrash } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import type {
  DowntimeWindow,
  ScreenTimeEntry,
  SiteTimeLimit,
  TestResponse,
  WebFilterMode,
  WebSettings,
} from '../../../shared/types';
import { DEFAULT_WEB_SETTINGS, MODEL_CHOICES } from '../../../shared/types';
import { EXAMPLE_WEB_CRITERIA, parseSiteInput, webSettingsProblem } from '../../../shared/web';
import { api } from '../api';

type Msg = { text: string; kind: 'ok' | 'error' } | null;

const MODES: Array<{ value: WebFilterMode; label: string; description: string }> = [
  { value: 'off', label: 'Off', description: 'Websites open freely. YouTube filtering is not affected.' },
  {
    value: 'monitor',
    label: 'Watch first',
    description:
      'Everything opens, and the AI judges each site in the background. See what it would close under Activity before you turn blocking on.',
  },
  {
    value: 'block',
    label: 'Block',
    description:
      'A new site waits a few seconds while the AI checks it. Sites that break your rules stay closed; when the AI is unsure, it asks you.',
  },
  {
    value: 'pinned',
    label: 'Only sites I picked',
    description: 'Nothing opens except sites you pinned as allowed (Pinned tab) and YouTube, which keeps its own rules.',
  },
];

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const PRESETS: Array<Omit<DowntimeWindow, 'id'>> = [
  { label: 'Bedtime', days: [0, 1, 2, 3, 4], start: '20:30', end: '07:00', allowPinned: false },
  { label: 'Homework', days: [1, 2, 3, 4], start: '16:00', end: '17:30', allowPinned: true },
];

function numberOrNull(v: string | number): number | null {
  return v === '' ? null : Math.max(0, Number(v) || 0);
}

function Note({ msg }: { msg: Msg }) {
  if (!msg) return null;
  return (
    <Alert
      color={msg.kind === 'ok' ? 'teal' : 'red'}
      icon={msg.kind === 'ok' ? <IconCircleCheck size={16} /> : <IconAlertCircle size={16} />}
    >
      {msg.text}
    </Alert>
  );
}

export default function WebPage() {
  const [s, setS] = useState<WebSettings>(DEFAULT_WEB_SETTINGS);
  const [today, setToday] = useState<ScreenTimeEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const [newLimit, setNewLimit] = useState<{ site: string; minutes: number | null }>({ site: '', minutes: 30 });
  const [limitError, setLimitError] = useState('');
  const [testInput, setTestInput] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResponse | null>(null);
  const [testError, setTestError] = useState('');

  const patch = (p: Partial<WebSettings>) => setS((prev) => ({ ...prev, ...p }));

  useEffect(() => {
    void api
      .getWeb()
      .then(({ web, today }) => {
        setS(web.settings);
        setToday(today);
        setLoaded(true);
      })
      .catch((e) => setMsg({ text: e instanceof Error ? e.message : 'Could not load website controls', kind: 'error' }));
  }, []);

  const save = async () => {
    const problem = webSettingsProblem(s);
    if (problem) {
      setMsg({ text: problem, kind: 'error' });
      return;
    }
    setSaving(true);
    setMsg(null);
    try {
      const web = await api.putWeb(s);
      setS(web.settings);
      setMsg({ text: 'Saved. Devices pick this up within about 5 minutes the first time, then within a minute.', kind: 'ok' });
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : 'Save failed', kind: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const setWindow = (id: string, p: Partial<DowntimeWindow>) =>
    patch({ downtime: s.downtime.map((w) => (w.id === id ? { ...w, ...p } : w)) });

  const addLimit = () => {
    const site = parseSiteInput(newLimit.site);
    if (!site || newLimit.minutes === null) {
      setLimitError('Enter a site like roblox.com and a number of minutes');
      return;
    }
    setLimitError('');
    patch({
      siteLimits: [...s.siteLimits.filter((l: SiteTimeLimit) => l.site !== site), { site, minutes: newLimit.minutes }],
    });
    setNewLimit({ site: '', minutes: 30 });
  };

  const runTest = async () => {
    setTesting(true);
    setTestError('');
    setTestResult(null);
    try {
      setTestResult(await api.test(testInput));
    } catch (e) {
      setTestError(e instanceof Error ? e.message : 'Test failed');
    } finally {
      setTesting(false);
    }
  };

  const saveBar = (
    <Stack gap="sm">
      <Group>
        <Button loading={saving} disabled={!loaded} onClick={() => void save()}>
          Save website controls
        </Button>
      </Group>
      <Note msg={msg} />
    </Stack>
  );

  return (
    <Stack gap="md">
      <Card>
        <Stack gap="sm">
          <div>
            <Title order={4}>Website filter</Title>
            <Text size="sm" c="dimmed">
              The same idea as your YouTube rules, for every other site your kids open in Chrome.
            </Text>
          </div>
          <Radio.Group value={s.mode} onChange={(v) => patch({ mode: v as WebFilterMode })} aria-label="Website filter">
            <Stack gap="xs">
              {MODES.map((m) => (
                <Radio key={m.value} value={m.value} label={m.label} description={m.description} disabled={!loaded} />
              ))}
            </Stack>
          </Radio.Group>
          <Textarea
            label="Website rules"
            description="In plain language, like your YouTube rules. These are separate: changing one never changes the other."
            autosize
            minRows={6}
            maxRows={20}
            value={s.criteria}
            onChange={(e) => patch({ criteria: e.currentTarget.value })}
            placeholder={EXAMPLE_WEB_CRITERIA}
            disabled={!loaded}
          />
          {loaded && !s.criteria.trim() && (
            <Group>
              <Button variant="light" size="xs" onClick={() => patch({ criteria: EXAMPLE_WEB_CRITERIA })}>
                Start from the example
              </Button>
            </Group>
          )}
          <Switch
            label="Force SafeSearch"
            description="Google, Bing, DuckDuckGo and Yahoo searches always run with explicit results filtered out"
            checked={s.safeSearch}
            onChange={(e) => patch({ safeSearch: e.currentTarget.checked })}
          />
          <Grid gutter="sm">
            <Grid.Col span={{ base: 12, sm: 4 }}>
              <Select
                label="AI model"
                data={[
                  { value: '', label: 'Same as YouTube' },
                  ...MODEL_CHOICES.map((m) => ({ value: m.id, label: m.label })),
                  ...(s.model && !MODEL_CHOICES.some((m) => m.id === s.model)
                    ? [{ value: s.model, label: `Custom: ${s.model}` }]
                    : []),
                ]}
                value={s.model ?? ''}
                onChange={(v) => patch({ model: v || null })}
                allowDeselect={false}
              />
            </Grid.Col>
            <Grid.Col span={{ base: 12, sm: 4 }}>
              <NumberInput
                label="Re-check sites after (days)"
                min={1}
                max={365}
                value={s.verdictTtlDays}
                onChange={(v) => patch({ verdictTtlDays: Math.max(1, Number(v) || 1) })}
              />
            </Grid.Col>
            <Grid.Col span={{ base: 12, sm: 4 }}>
              <NumberInput
                label="New site checks per day, at most"
                min={0}
                max={5000}
                value={s.maxNewChecksPerDay}
                onChange={(v) => patch({ maxNewChecksPerDay: Math.max(0, Number(v) || 0) })}
              />
            </Grid.Col>
          </Grid>
          <Text size="xs" c="dimmed">
            Each site is checked once and remembered for the whole family, so cost follows new sites, not page views.
            Past the daily maximum, new sites wait until tomorrow; sites already checked keep working.
          </Text>
          {saveBar}
        </Stack>
      </Card>

      <Card>
        <Stack gap="sm">
          <div>
            <Title order={4}>Downtime</Title>
            <Text size="sm" c="dimmed">
              Hours when websites are closed, YouTube included. Works with the filter on or off. Times are in your
              family's timezone.
            </Text>
          </div>
          {s.downtime.map((w) => (
            <Card key={w.id} padding="sm" bg="gray.0">
              <Stack gap="xs">
                <Group gap="xs" align="flex-end" wrap="wrap">
                  <TextInput
                    label="Name"
                    w={150}
                    value={w.label}
                    onChange={(e) => setWindow(w.id, { label: e.currentTarget.value })}
                  />
                  <TextInput
                    label="From"
                    type="time"
                    w={120}
                    value={w.start}
                    onChange={(e) => setWindow(w.id, { start: e.currentTarget.value || w.start })}
                  />
                  <TextInput
                    label={w.end <= w.start ? 'Until (next day)' : 'Until'}
                    type="time"
                    w={130}
                    value={w.end}
                    onChange={(e) => setWindow(w.id, { end: e.currentTarget.value || w.end })}
                  />
                  <ActionIcon
                    variant="subtle"
                    color="red"
                    size="lg"
                    aria-label={`Remove ${w.label}`}
                    onClick={() => patch({ downtime: s.downtime.filter((x) => x.id !== w.id) })}
                  >
                    <IconTrash size={16} />
                  </ActionIcon>
                </Group>
                <Chip.Group
                  multiple
                  value={w.days.map(String)}
                  onChange={(v) => setWindow(w.id, { days: (v as string[]).map(Number).sort() })}
                >
                  <Group gap={6}>
                    {DAYS.map((d, i) => (
                      <Chip key={d} value={String(i)} size="xs">
                        {d}
                      </Chip>
                    ))}
                  </Group>
                </Chip.Group>
                {w.days.length === 0 && (
                  <Text size="xs" c="red">
                    Pick at least one day, or this won't be saved.
                  </Text>
                )}
                <Checkbox
                  size="sm"
                  label="Sites I pinned as allowed still work"
                  checked={w.allowPinned}
                  onChange={(e) => setWindow(w.id, { allowPinned: e.currentTarget.checked })}
                />
              </Stack>
            </Card>
          ))}
          <Group gap="xs">
            {PRESETS.map((p) => (
              <Button
                key={p.label}
                size="xs"
                variant="default"
                leftSection={<IconPlus size={14} />}
                disabled={!loaded}
                onClick={() => patch({ downtime: [...s.downtime, { ...p, id: Math.random().toString(36).slice(2, 10) }] })}
              >
                {p.label}
              </Button>
            ))}
          </Group>
          {saveBar}
        </Stack>
      </Card>

      <Card>
        <Stack gap="sm">
          <div>
            <Title order={4}>Browsing time</Title>
            <Text size="sm" c="dimmed">
              Counts time actually spent looking at a site in Chrome, YouTube included. Resets at midnight. Extra
              minutes you give a device on the Time tab count here too.
            </Text>
          </div>
          {today.length > 0 && (
            <Group gap="xs">
              {today.map((t) => (
                <Badge key={t.deviceName} size="lg" variant="light" color="gray">
                  {t.deviceName}: {Math.round(t.secondsToday / 60)}m today
                </Badge>
              ))}
            </Group>
          )}
          <Grid gutter="sm">
            <Grid.Col span={{ base: 12, sm: 6 }}>
              <NumberInput
                label="All websites, per day (minutes)"
                description="Blank = no limit"
                min={0}
                max={1440}
                value={s.dailyLimitMinutes ?? ''}
                onChange={(v) => patch({ dailyLimitMinutes: numberOrNull(v) })}
              />
            </Grid.Col>
            <Grid.Col span={{ base: 12, sm: 6 }}>
              <NumberInput
                label="On weekends (minutes)"
                description="Blank = same as above. Weekend hours come from the Rules tab"
                min={0}
                max={1440}
                value={s.weekendDailyLimitMinutes ?? ''}
                onChange={(v) => patch({ weekendDailyLimitMinutes: numberOrNull(v) })}
              />
            </Grid.Col>
          </Grid>
          <Text size="sm" fw={500}>
            Limits for single sites
          </Text>
          {s.siteLimits.map((l) => (
            <Group key={l.site} justify="space-between" wrap="nowrap">
              <Text size="sm">
                <b>{l.site}</b>: {l.minutes} minutes a day
              </Text>
              <Button
                size="compact-sm"
                variant="default"
                onClick={() => patch({ siteLimits: s.siteLimits.filter((x) => x.site !== l.site) })}
              >
                Remove
              </Button>
            </Group>
          ))}
          <Group gap="xs" align="flex-end">
            <TextInput
              label="Site"
              placeholder="roblox.com"
              value={newLimit.site}
              onChange={(e) => setNewLimit({ ...newLimit, site: e.currentTarget.value })}
              error={limitError || undefined}
            />
            <NumberInput
              label="Minutes a day"
              w={130}
              min={0}
              max={1440}
              value={newLimit.minutes ?? ''}
              onChange={(v) => setNewLimit({ ...newLimit, minutes: numberOrNull(v) })}
            />
            <Button variant="default" leftSection={<IconPlus size={14} />} onClick={addLimit}>
              Add
            </Button>
          </Group>
          <Switch
            label='"Block today" and "Wind down" close every site, not just YouTube'
            checked={s.deviceBlockCoversWeb}
            onChange={(e) => patch({ deviceBlockCoversWeb: e.currentTarget.checked })}
          />
          {saveBar}
        </Stack>
      </Card>

      <Card>
        <Stack gap="sm">
          <div>
            <Title order={4}>Test a site</Title>
            <Text size="sm" c="dimmed">
              See how your saved website rules judge an address right now.
            </Text>
          </div>
          <Group wrap="nowrap" align="flex-end">
            <TextInput
              style={{ flex: 1 }}
              aria-label="Website address to test"
              value={testInput}
              onChange={(e) => setTestInput(e.currentTarget.value)}
              placeholder="example.com"
            />
            <Button
              loading={testing}
              disabled={!testInput.trim()}
              leftSection={<IconFlask size={16} />}
              onClick={() => void runTest()}
            >
              Run test
            </Button>
          </Group>
          {testError && <Note msg={{ text: testError, kind: 'error' }} />}
          {testResult && (
            <Card padding="sm" bg="gray.0">
              <Group gap="xs" mb={4}>
                <Text fw={600} size="sm">
                  {(testResult.extracted as { title: string }).title}
                </Text>
                <Badge color={{ allow: 'teal', block: 'red', unsure: 'yellow' }[testResult.verdict.decision]}>
                  {testResult.verdict.decision}
                </Badge>
              </Group>
              <Text size="sm" c="dimmed">
                {testResult.verdict.reason}
              </Text>
            </Card>
          )}
        </Stack>
      </Card>
    </Stack>
  );
}
