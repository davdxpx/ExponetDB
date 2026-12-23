/** The timeline of one database: its changes, its problems and its health, day by day. */
export const timelineMessages = {
  'timeline.title': 'What happened',
  'timeline.description':
    'Changes, problems and times of bad health of this database, newest first. Times are UTC.',
  'timeline.what': 'History',
  'timeline.what.changes': 'Changes',
  'timeline.what.problems': 'Problems',
  'timeline.what.health': 'Health',
  'timeline.show.label': 'What the list shows',
  'timeline.show.all': 'Everything',
  'timeline.show.changes': 'Changes',
  'timeline.show.problems': 'Problems',
  'timeline.today': 'Today',
  'timeline.yesterday': 'Yesterday',
  'timeline.unknownDay': 'Time unknown',
  'timeline.unknownTime': 'Time unknown',
  'timeline.from': 'From {time}',
  'timeline.to': 'To {time}',
  'timeline.fromStart': 'It can have begun earlier: health is not read further back.',
  'timeline.empty.all': 'No entry to show',
  'timeline.empty.changes': 'No change to show',
  'timeline.empty.problems': 'No problem to show',
  'timeline.empty.description':
    'What was read holds no entry you may see. The lines below say how far it goes.',
  'timeline.empty.heldBack':
    'The part of the list read so far holds no entry. Entries from before it were read and show once the older entries are read.',
  'timeline.notes': 'What the list leaves out',
  'timeline.about': 'How this list is made',
  'timeline.until': 'The list ends at {time}. Older entries are not read yet ({what}).',
  'timeline.older': 'Show older entries',
  'timeline.heldBack':
    '{count, plural, one {# entry} other {# entries}} from before that time, open problems among them if there are any, show once the older entries are read.',
  'timeline.older.none': 'No older entry came. There are more pages.',
  'timeline.older.added': 'Older entries were read.',
  'timeline.older.all': 'There are no older pages.',
  'timeline.older.failed': 'Older entries could not be read. {reason}',
  'timeline.olderProblems':
    'Problems found before {time} are not read yet, so one of them that has ended since is missing here.',
  'timeline.scope':
    'A change stands at the time it was asked for. Work on the whole cluster or its server, such as a backup, is listed under Operations. Changes you may not see are left out.',
  'timeline.health.none':
    'No health sample of this database is kept, so the list says nothing about its health.',
  'timeline.health.since':
    'Health is read for the last 14 days, in steps of {minutes} minutes, so a bad time can be shorter than shown. The first sample kept is from {time}.',
  'timeline.health.shortPauses':
    '{count, plural, one {# pause} other {# pauses}} of less than 10 minutes without a health sample left out here; the health history on the overview shows every pause.',
  'timeline.missing.failed': '{what}: could not be read. {reason}',
  'timeline.missing.denied': '{what}: you do not have the permission {permission}.',
  'timeline.missing.old':
    '{what}: could not be read again, so newer entries can be missing. {reason}',
  'timeline.missing.pauses':
    'Health: pauses without samples after {time} are too many to be listed, so a current one can be missing.',
  'timeline.change.migration': 'Migration',
  'timeline.change.more': '(+{count})',
  'timeline.change.ran': 'Ran at {time}',
  'timeline.change.applied': 'Applied',
  'timeline.change.appliedVerified': 'Applied and verified',
  'timeline.change.outcome': '{applied}. {verified}.',
  'timeline.problem.found': 'Problem found',
  'timeline.problem.noted': 'Noted',
  'timeline.problem.ended': 'Problem ended',
  'timeline.problem.accepted': 'Problem accepted as it is',
  'timeline.problem.superseded': 'Problem replaced by a newer one',
  'timeline.problem.closed': 'Problem closed',
  'timeline.problem.latest': 'A problem is shown with its latest text and severity.',
  'timeline.problem.scope':
    'Open problems of the whole cluster, such as a failed restore drill, are listed under Backups.',
  'timeline.problem.open': 'Still open',
  'timeline.unwell.unreachable': 'Not reachable',
  'timeline.unwell.unhealthy': 'Unhealthy',
  'timeline.unwell.degraded': 'Limited',
  'timeline.unwell.suspended': 'Suspended, or not the database ExponetDB knows',
  'timeline.unwell.unknown': 'Health could not be determined',
  'timeline.unwell.detail':
    '{count} of {samples} health samples between {from} and {until} were not healthy. The title names the worst.',
  'timeline.unwell.since':
    '{count} of {samples} health samples since {from} were not healthy. The title names the worst; the state now stands at the top of the page.',
  'timeline.pause.title': 'Not observed',
  'timeline.pause.titleBarely': 'Barely observed',
  'timeline.pause.none': 'No health sample between {from} and {until}.',
  'timeline.pause.atMost':
    'At most {count, plural, one {# health sample} other {# health samples}} between {from} and {until}.',
  'timeline.pause.toNow': 'It had not ended when health was last read.',
  'timeline.pause.cut': 'It can have gone on longer: the pauses after it are not listed.',
} as const
