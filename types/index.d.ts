export type Counters = { iters: number; turns: number }

declare module 'claude-code' {
  interface PluginState {
    learn: { counters: Shaped<Counters>; fork: Shaped<string | null> }
  }
}
