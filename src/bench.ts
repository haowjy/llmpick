// Measures a serving profile's speed through its OpenAI-compatible endpoint.

/** One request: how fast the prompt was read and how fast the reply came out. */
export type Measure = { prompt: number; promptRate: number; gen: number; genRate: number };

/** Prompt sizes, in tokens, matching how profiles.toml writes speeds: tok/s at 3K / 32K prompt tokens. */
export const SIZES = [3000, 32000];
export const REPLY = 128;

const WORDS = (
  "river stone lantern harbor quiet copper meadow signal winter orchard engine paper silver " +
  "garden thunder ladder mirror violet canyon market feather candle island marble shadow " +
  "compass velvet anchor prairie glacier ember willow beacon tunnel saddle crystal orbit " +
  "harvest falcon timber ribbon summit cobalt thistle quarry harbor lagoon parcel"
).split(" ");

/**
 * Text of about `tokens` tokens. Random words, so no two requests share a prefix and a
 * server's prompt cache can't make a later one look faster.
 */
function filler(tokens: number): string {
  const out: string[] = [];
  for (let i = 0; i < tokens / 1.3; i++) out.push(WORDS[Math.floor(Math.random() * WORDS.length)]);
  return out.join(" ");
}

/**
 * Sends one streamed chat request of about `promptTokens` tokens and times it. Uses the
 * engine's own timings when it reports them (llama.cpp does), else the clock: the prompt
 * is read before the first token arrives, and the rest is generation.
 */
export async function measure(base: string, promptTokens: number, signal?: AbortSignal): Promise<Measure> {
  const content = `${filler(promptTokens)}\n\nSummarise the text above in one long paragraph.`;
  const t0 = performance.now();
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // No "model": a server that hosts one model serves it, and mlx_lm.server would try to load a named one.
    body: JSON.stringify({ messages: [{ role: "user", content }], max_tokens: REPLY, temperature: 0, stream: true, stream_options: { include_usage: true } }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`${res.status} ${((await res.text().catch(() => "")) || res.statusText).slice(0, 200)}`);
  let first = 0;
  let last = 0;
  let chunks = 0;
  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  let timings: { prompt_n?: number; prompt_per_second?: number; predicted_n?: number; predicted_per_second?: number } | undefined;
  let rest = "";
  const decoder = new TextDecoder();
  for await (const part of res.body) {
    rest += decoder.decode(part, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
      const msg = JSON.parse(line.slice(5));
      const delta = msg.choices?.[0]?.delta;
      if (delta?.content || delta?.reasoning_content || delta?.reasoning) {
        last = performance.now();
        first ||= last;
        chunks++;
      }
      usage = msg.usage ?? usage;
      timings = msg.timings ?? timings;
    }
  }
  if (!first) throw new Error("the server sent no tokens");
  if (timings?.prompt_per_second && timings.predicted_per_second)
    return { prompt: timings.prompt_n ?? 0, promptRate: timings.prompt_per_second, gen: timings.predicted_n ?? 0, genRate: timings.predicted_per_second };
  const prompt = usage?.prompt_tokens ?? Math.round(content.length / 4);
  const gen = usage?.completion_tokens ?? chunks;
  return { prompt, promptRate: prompt / ((first - t0) / 1000), gen, genRate: last > first ? (gen - 1) / ((last - first) / 1000) : 0 };
}

/** "3K", "32K": a prompt size as profiles.toml's comment names it. */
export const sizeLabel = (tokens: number) => `${Math.round(tokens / 1000)}K`;
