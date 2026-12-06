/**
 * The grammars of registry names the settings forms check before a request (the server checks
 * again): a slug (the segment of a target path) and a display name. A module of its own, without
 * React, so a route that needs it does not pull a page into the entry chunk.
 */
export const SLUG = /^[a-z][a-z0-9-]{0,38}$/
export const DISPLAY_NAME = /^[^\p{Cc}]{1,120}$/u
