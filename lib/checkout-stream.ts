import { resolveSession } from "./checkout-status";

// Both event-stream URLs use the same receipt check as JSON. Schedule the
// next read only after the last has finished, and stop on disconnect.
export function streamCheckout(id: string, signal: AbortSignal, includeId: boolean): Response {
  const encoder = new TextEncoder();
  let poll: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  function stop() {
    stopped = true;
    clearTimeout(poll);
    signal.removeEventListener("abort", stop);
  }

  const stream = new ReadableStream({
    start(controller) {
      const started = Date.now();
      const send = (payload: object, terminal = true) => {
        if (stopped) return;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        if (terminal) {
          stop();
          controller.close();
        }
      };
      const check = async () => {
        if (stopped) return;
        try {
          const row = await resolveSession(id);
          if (!row) return send({ error: "Session not found" });
          const done = row.status !== "pending";
          send({
            ...(includeId && { id: row.id }), status: row.status, amountSats: row.amountSats,
            ...(row.paidAt && { paidAt: row.paidAt }), ...(row.demoMode && { demoMode: true }),
          }, done);
          if (!done && !stopped) {
            if (Date.now() - started >= 15 * 60 * 1000) return send({ error: "Status request timed out" });
            poll = setTimeout(check, 2000);
          }
        } catch {
          send({ error: "Unable to check status" });
        }
      };
      if (signal.aborted) { controller.close(); return; }
      signal.addEventListener("abort", stop, { once: true });
      void check();
    },
    cancel: stop,
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive", "X-Accel-Buffering": "no",
    },
  });
}
