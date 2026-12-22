import { InstallationAlertSchema } from '@exponetdb/contracts'
import type { JsonObject } from '@exponetdb/kernel'

/** The words of the mails (self-observability.md §8.3): an event of the outbox as subject and text. */

const TITLES: Readonly<Record<string, string>> = {
  'breakglass.activated': 'Break-glass was activated.',
  'breakglass.escalated': 'A break-glass activation was not acknowledged.',
  'breakglass.revoked': 'Break-glass was revoked.',
  'notify.channel_changed': 'A notification channel was added or changed.',
  'notify.channel_test': 'This channel works.',
}

const FOOTER =
  'This message comes from ExponetDB. Everything it reports is in the Web App under Settings, Notifications.'

/** One line per field with a value; payloads hold ids, paths, tiers, rules and times only. */
function fields(payload: JsonObject): string[] {
  return Object.entries(payload).flatMap(([key, value]) => {
    if (
      key === 'event' ||
      key === 'deliveryId' ||
      key === 'text' ||
      key === 'again' ||
      value === null
    )
      return []
    return [`${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`]
  })
}

export function mailWords(event: string, payload: JsonObject): { subject: string; text: string } {
  const alert = InstallationAlertSchema.safeParse(payload['alert'])
  if (alert.success) {
    const a = alert.data
    if (event === 'alert.resolved') {
      return {
        subject: `[ExponetDB] Over: ${a.title}`,
        text: `Over: ${a.title}\n\nIt began at ${a.openedAt}${a.resolvedAt === null ? '' : ` and was over at ${a.resolvedAt}`}.\n\n${FOOTER}\n`,
      }
    }
    return {
      subject: `[ExponetDB] ${event === 'alert.reminder' ? 'Not acknowledged: ' : ''}${a.severity === 'critical' ? 'Critical' : 'Warning'}: ${a.title}`,
      text: [
        a.title,
        `What happened: ${a.cause}`,
        `What follows: ${a.consequence}`,
        `Next step: ${a.nextStep}`,
        `Since: ${a.openedAt}`,
        ...(event === 'alert.reminder'
          ? [
              'Nobody has acknowledged this since it began or came back. To end these reminders, acknowledge it in the Web App under Settings, Notifications.',
            ]
          : []),
        FOOTER,
        '',
      ].join('\n\n'),
    }
  }
  if (event === 'alert.summary') {
    const n = (key: string) => (typeof payload[key] === 'number' ? (payload[key] as number) : 0)
    const counts = [
      ...(n('critical') === 0 ? [] : [`${n('critical')} critical`]),
      ...(n('warnings') === 0
        ? []
        : [`${n('warnings')} ${n('warnings') === 1 ? 'warning' : 'warnings'}`]),
      ...(n('over') === 0 ? [] : [`${n('over')} over`]),
    ]
    return {
      subject: `[ExponetDB] Alerts: ${counts.join(', ')}`,
      text: `${String(payload['text'] ?? '')}\n\n${FOOTER}\n`,
    }
  }
  if (event === 'notify.weekly') {
    const open = typeof payload['open'] === 'number' ? payload['open'] : 0
    return {
      subject: `[ExponetDB] Weekly: ${open === 0 ? 'all is well' : `${open} ${open === 1 ? 'alert' : 'alerts'} open`}`,
      text: `${String(payload['text'] ?? '')}\n\n${FOOTER}\n`,
    }
  }
  const title = TITLES[event] ?? `ExponetDB reports: ${event}`
  const said = payload['text']
  return {
    subject: `[ExponetDB] ${title}`,
    text: `${[title, typeof said === 'string' ? said : fields(payload).join('\n'), FOOTER].join('\n\n')}\n`,
  }
}
