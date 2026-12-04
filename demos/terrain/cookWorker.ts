/**
 * The cook worker: the library's own browser worker entry, and nothing else.
 *
 * A module of the page's own rather than `pcg-ts/worker/browser?worker`,
 * because `new Worker(new URL(...))` is the one spelling every bundler
 * reads the same way, and a package name cannot go in a `URL`.
 */
import "pcg-ts/worker/browser";
