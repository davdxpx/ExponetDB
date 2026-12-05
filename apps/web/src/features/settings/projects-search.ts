/**
 * The URL state of `/settings/projects`: the project whose edit sheet is open. A module of its
 * own, without React, so the route's `validateSearch` does not pull the page into the entry chunk.
 */
export interface ProjectsSearch {
  /** The project whose edit sheet is open (`prj_…`). */
  readonly edit?: string
}

const PROJECT_ID = /^prj_[0-7][0-9A-HJKMNP-TV-Z]{25}$/

/** The validated search of the page (the router's `validateSearch`): an unknown shape is dropped. */
export function projectsSearch(raw: Readonly<Record<string, unknown>>): ProjectsSearch {
  const edit = raw['edit']
  return typeof edit === 'string' && PROJECT_ID.test(edit) ? { edit } : {}
}
