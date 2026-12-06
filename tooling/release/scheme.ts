import { type ComponentId, type ComponentSpec, componentSpec } from './components.ts'
import { compareFourPart, parseFourPart } from './fourpart.ts'
import { compareVersions, parseVersion } from './semver.ts'

/**
 * Version text per component scheme (versioning.md §3 and §3a): which texts
 * are versions, how they order, and which version a tag stands for (a legacy
 * base tag of an earlier scheme maps to its documented value).
 */

export function isVersionOf(spec: ComponentSpec, text: string): boolean {
  return spec.scheme === 'four-part'
    ? parseFourPart(text) !== undefined
    : parseVersion(text) !== undefined
}

export function compareFor(spec: ComponentSpec, a: string, b: string): number {
  if (spec.scheme === 'four-part') {
    const [x, y] = [parseFourPart(a), parseFourPart(b)]
    return x === undefined || y === undefined ? 0 : compareFourPart(x, y)
  }
  const [x, y] = [parseVersion(a), parseVersion(b)]
  return x === undefined || y === undefined ? 0 : compareVersions(x, y)
}

/**
 * The version a tag `<component>@<text>` stands for: the legacy mapping when
 * the tag is a listed legacy base, else the text itself when it is a version
 * of the component's scheme, else `undefined` (not a tag of the train).
 */
export function tagVersion(id: ComponentId, text: string): string | undefined {
  const spec = componentSpec(id)
  const legacy = spec.legacyBases?.[`${id}@${text}`]
  if (legacy !== undefined) return legacy
  return isVersionOf(spec, text) ? text : undefined
}
