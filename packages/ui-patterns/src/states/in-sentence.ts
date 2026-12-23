/**
 * A label as it reads inside a sentence: "Server list" becomes "server list". Labels start with a
 * capital because most stand alone; the states put them after "Could not read" or "Loading". A
 * first word with another capital or a digit keeps its case ("API keys", "PostgreSQL version"),
 * and so does a name of several capitalized words ("Control Plane health").
 */
export function inSentence(label: string): string {
  const [first = '', second = ''] = label.split(' ')
  if (/[\p{Lu}\p{N}]/u.test(first.slice(1)) || /^\p{Lu}/u.test(second)) return label
  return label.charAt(0).toLowerCase() + label.slice(1)
}
