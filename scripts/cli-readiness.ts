// Wait for the launcher to acknowledge startup. The runtime can already
// answer HTTP requests before the launcher finishes its own health check.
export async function readyUrl(stdout: ReturnType<typeof Bun.spawn>["stdout"], timeoutMilliseconds = 15_000): Promise<string> {
  if (!(stdout instanceof ReadableStream)) throw new Error("CLI stdout is unavailable");
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const ready = (async () => {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`CLI exited before listening:\n${output}`);
      output += decoder.decode(chunk.value, { stream: true });
      try {
        const result = JSON.parse(output) as { ok?: boolean; url?: string };
        if (result.ok && result.url) return result.url;
      } catch { /* Wait for the complete, pretty-printed startup object. */ }
    }
  })();
  try {
    return await Promise.race([
      ready,
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("server startup timed out")), timeoutMilliseconds); }),
    ]);
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }
}
