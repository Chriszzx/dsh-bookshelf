// Condition polling shared by the browser suites. A suite must wait for an
// observable state instead of guessing a delay: `until(predicate)` polls until
// the predicate is truthy and fails with the budget it waited. Two narrower
// primitives cover the cases where no positive state exists:
//   - `hold(ms, predicate)` keeps re-checking an invariant for a bounded window
//     ("nothing must appear / nothing must change") so a late repaint is seen;
//   - `settle(ms)` is the only fixed wait, for a repaint that truly carries no
//     observable signal. Do not add other sleeps.
// Budgets scale by 1.5 on CI: a loaded runner is slower, not different. A test
// page installs the same semantics with `conditionRuntimeScript()` so the
// in-page predicates and the Node-side probes share one helper.
export const CI_SCALE = process.env.CI ? 1.5 : 1

export function scaled(milliseconds) {
  return Math.round(milliseconds * CI_SCALE)
}

// 12s is enough for a cold EPUB/PDF load or a font swap on a slow runner.
export const POLL_BUDGET_MS = scaled(12000)
export const POLL_INTERVAL_MS = scaled(40)
// A repaint after a hover/focus/click needs a few frames, not a second.
export const SETTLE_MS = scaled(350)

// Node-side polling for state owned by the harness (a Host response, a counter
// the fake service incremented), not by the page. Async probes are awaited.
export async function until(probe, { timeout = POLL_BUDGET_MS, interval = POLL_INTERVAL_MS, message } = {}) {
  const started = performance.now()
  let lastError = null
  for (;;) {
    let value = false
    try {
      value = await probe()
    } catch (error) {
      // A probe may run while the page navigates; the next poll retries it.
      lastError = error
    }
    if (value) return value
    if (performance.now() - started >= timeout) {
      const detail = lastError ? ` (last error: ${lastError.message})` : ''
      throw Error(`Timed out after ${timeout}ms waiting for ${message ?? probe}${detail}`)
    }
    await new Promise(resolve => setTimeout(resolve, interval))
  }
}

// Installed into the test page. Stringified into the page so a suite only adds
// `conditionRuntimeScript()` and gets the scaled constants for free.
export function installConditionRuntime({ budget, interval, settle, scale }) {
  const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
  window.POLL_BUDGET_MS = budget
  window.POLL_INTERVAL_MS = interval
  window.SETTLE_MS = settle
  window.CI_SCALE = scale
  window.wait = wait
  window.until = async (predicate, options = {}) => {
    const timeout = options.timeout ?? window.POLL_BUDGET_MS
    const step = options.interval ?? window.POLL_INTERVAL_MS
    const started = performance.now()
    let lastError = null
    for (;;) {
      let value = false
      try {
        value = await predicate()
      } catch (error) {
        lastError = error
      }
      if (value) return value
      if (performance.now() - started >= timeout) {
        const detail = lastError ? ` (last error: ${lastError.message})` : ''
        throw Error(`Timed out after ${Math.round(timeout)}ms waiting for ${options.message ?? predicate}${detail}`)
      }
      await wait(step)
    }
  }
  // A bounded window for "this must not change" assertions. The predicate is
  // re-read on every poll, so a late frame that appears after a failure is
  // caught instead of being assumed absent from one snapshot.
  window.hold = async (milliseconds, predicate, message = String(predicate)) => {
    const duration = Math.round(milliseconds * window.CI_SCALE)
    const started = performance.now()
    for (;;) {
      const value = await predicate()
      if (!value) throw Error(`Invariant broken while waiting for ${message}: ${JSON.stringify(value)}`)
      if (performance.now() - started >= duration) return value
      await wait(window.POLL_INTERVAL_MS)
    }
  }
  // The only fixed wait: a repaint with no observable signal. Explicit values
  // scale with the runner too, so a short human-scale window stays short but
  // never becomes tighter than the poll interval on CI.
  window.settle = (milliseconds = window.SETTLE_MS) => {
    const duration = milliseconds === window.SETTLE_MS ? window.SETTLE_MS : Math.round(milliseconds * window.CI_SCALE)
    return wait(Math.max(duration, window.POLL_INTERVAL_MS))
  }
}

export function conditionRuntimeScript(options = {}) {
  const config = {
    budget: options.budget ?? POLL_BUDGET_MS,
    interval: options.interval ?? POLL_INTERVAL_MS,
    settle: options.settle ?? SETTLE_MS,
    scale: CI_SCALE,
  }
  return `(${installConditionRuntime.toString()})(${JSON.stringify(config)});`
}
