// A fake SDK `query`: the test pushes messages it yields, and it records its options
// and every user message it reads from the streaming prompt.
export function fakeQuery() {
  const f = {
    options: undefined as any,
    received: [] as any[],
    interrupted: 0,
    items: [] as ({ msg: any } | { end: true } | { error: Error })[],
    wake: undefined as undefined | (() => void),
    push(item: { msg: any } | { end: true } | { error: Error }) { f.items.push(item); f.wake?.(); },
    emit(msg: any) { f.push({ msg }); },
    end() { f.push({ end: true }); },
    fail(e: Error) { f.push({ error: e }); },
    ask(tool: string, input: Record<string, unknown>) {
      return f.options.canUseTool(tool, input, { signal: new AbortController().signal });
    },
  };
  const query = (params: { prompt: any; options: any }) => {
    f.options = params.options;
    if (typeof params.prompt !== "string") {
      (async () => { for await (const m of params.prompt) f.received.push(m); f.end(); })();
    }
    async function* gen() {
      for (;;) {
        while (!f.items.length) await new Promise<void>((r) => (f.wake = r));
        const it = f.items.shift()!;
        if ("end" in it) return;
        if ("error" in it) throw it.error;
        yield it.msg;
      }
    }
    return Object.assign(gen(), { interrupt: async () => { f.interrupted++; }, close: () => f.end() });
  };
  return { f, query: query as any };
}
