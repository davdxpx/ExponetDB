// Component tests of the Web App mount the whole app (session guard, shell,
// lazy route chunks) in jsdom. Testing Library waits 1 s for an element by
// default; on a loaded machine the first render of a page can take longer, and
// the test then failed before the page existed (the activity page's stale-read
// test, under parallel load). The waits get the budget the CI runner needs, as
// the test timeout did; an element that never appears still fails the test.
import { configure } from '@testing-library/react'
import { en } from '../src/lib/i18n/en.ts'
import { installCatalog } from '../src/lib/i18n/i18n.ts'

// The app loads the catalog beyond its core with the root route; tests that render a component
// on its own need every message at once.
installCatalog(en)

configure({ asyncUtilTimeout: 10_000 })
